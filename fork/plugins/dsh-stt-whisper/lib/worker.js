// @idris/dsh-stt-whisper worker — private child process entry.
// Loads the Whisper ONNX encoder/decoder pair through sherpa-onnx-node (CPU),
// trims silence with Silero VAD, listens on an authenticated loopback port,
// and prints `{"port":N}` + newline as its only stdout output. The Host passes
// configuration and model paths as JSON in argv[2] and the bearer secret in
// DSH_SPEECH_TOKEN (removed from the environment once read).
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import z$1 from "@deepseek-ai/schemastery";
import { MAX_TIMER_DELAY_MS } from "@deepseek-ai/dsh-timeout";
import { validateWave } from "@deepseek-ai/dsh-experimental-speech-to-text/wave";
import { createServer } from "node:http";
import { timingSafeEqual } from "node:crypto";

//#region lib/types/config.js
const Config = z$1.object({
	providerId: z$1.string().min(1).default("whisper-local"),
	dataRoot: z$1.string().min(1).required(),
	modelDirectory: z$1.union([z$1.string().min(1), z$1.const(void 0)]),
	vadModelPath: z$1.union([z$1.string().min(1), z$1.const(void 0)]),
	model: z$1.union(["small", "turbo"]).default("small"),
	precision: z$1.union(["int8", "fp32"]).default("int8"),
	modelOrigin: z$1.union([z$1.string().pattern(/^https?:\/\/[^/\s?#@]+\/?$/), z$1.const(void 0)]),
	modelOrigins: z$1.array(z$1.string().pattern(/^https?:\/\/[^/\s?#@]+\/?$/)).min(1).default(["https://huggingface.co", "https://hf-mirror.com"]),
	modelProbeTimeoutMs: z$1.natural().min(1).max(MAX_TIMER_DELAY_MS).default(3e3),
	threads: z$1.natural().min(1).default(4),
	segmentSeconds: z$1.number().min(1).max(120).default(30),
	vadThreshold: z$1.number().min(0).max(1).default(.5),
	minSpeechSeconds: z$1.number().min(0).default(.25),
	minSilenceSeconds: z$1.number().min(.01).default(.5),
	vadOnsetPaddingSeconds: z$1.number().min(0).max(1).default(.3),
	maxAudioBytes: z$1.natural().min(46).default(4 * 1024 * 1024),
	prepareTimeoutMs: z$1.natural().min(1).max(MAX_TIMER_DELAY_MS).default(36e5),
	inferenceTimeoutMs: z$1.natural().min(1).max(MAX_TIMER_DELAY_MS).default(12e4),
	idleTimeoutMs: z$1.natural().max(MAX_TIMER_DELAY_MS).default(3e5),
	maxPending: z$1.natural().min(1).default(4),
	graceMs: z$1.natural().min(1).max(MAX_TIMER_DELAY_MS).default(1e3),
	maxLogBytes: z$1.natural().min(1).default(64 * 1024),
	maxResponseBytes: z$1.natural().min(1).default(128 * 1024),
	progressIntervalMs: z$1.natural().min(1).max(MAX_TIMER_DELAY_MS).default(100)
});
//#endregion

//#region lib/types/input.js
/** Whisper language support and input failures that leave native inference untouched. */
const languages = [
	"auto",
	"en",
	"zh",
	"yue",
	"ja",
	"ko",
	"ru",
	"de",
	"fr",
	"es",
	"pt",
	"it"
];
/** A request rejected before native inference; the loaded worker remains reusable. */
var SpeechInputError = class extends Error {};
/**
* Validate a recording before touching the native recognizer.
* @param audio - untrusted WAV request bytes.
* @param language - requested Whisper language hint.
* @param maxAudioBytes - configured worker byte limit.
* @returns validated audio duration in seconds; invalid inputs throw SpeechInputError.
*/
function validateInput(audio, language, maxAudioBytes) {
	if (!languages.includes(language)) throw new SpeechInputError("Unsupported Whisper language");
	if (audio.byteLength > maxAudioBytes) throw new SpeechInputError("Speech audio exceeds the worker byte limit");
	try {
		return validateWave(audio, maxAudioBytes / 32e3);
	} catch (error) {
		throw new SpeechInputError("Invalid speech WAV", { cause: error });
	}
}
//#endregion

//#region lib/types/inference.js
/** CPU Whisper inference and Silero segmentation, confined to the recognition process. */
/**
* Whisper was trained on YouTube subtitles and emits audio-event tags
* ([MUSIC], (clears throat), [BLANK_AUDIO], ...) on silence or ambiguous
* passages. Dictation must not carry them: strip every bracketed span and
* every parenthesized span whose content names an audio event, then collapse
* the whitespace the removal leaves behind.
* @param text - one segment's raw recognizer output.
* @returns the same text without event tags.
*/
const eventVocab = "music|playing|play|player|instrument|piano|guitar|drums?|violin|song|songs|tune|melody|theme|soundtrack|intro|outro|title|credits?|laughter|laugh|laughs|laughing|chuckles?|chuckling|clears?\\s+throat|cough|coughs|coughing|sneeze|sneezes|sneezing|applause|cheer|cheers|cheering|clap|claps|clapping|whistle|whistles|whistling|scream|screams|screaming|shout|shouts|shouting|yell|yells|yelling|gasps?|gasping|sigh|sighs|sighing|yawn|yawns|yawning|snor(e|es|ing)|footsteps?|step|steps|typing|types?|keyboard|click|clicks|clicking|knock|knocks|knocking|ring|rings|ringing|ringtone|bell|bells|beep|beeps|beeping|buzz|buzzing|hum|humming|hums|noise|noises|sound|sounds|static|interference|background|ambient|silence|blank|audio|announcement|engine|motor|siren|alarm|horn|honk|honking|brakes?|screech|screeching|crash|collision|impact|explosion|explosions|gunshot|gunshots|bang|boom|bird|birds|chirp|chirping|bark|barking|meow|meowing|animal|animals|wind|rain|thunder|water|clock|tick|ticking|chime|chimes|machine|fan|vacuum|dishwasher|refrigerator|eating|chewing|chips?|crunching|drinking|sipping|slurping|breath|breathing|breathes|exhale|exhaling|inhale|inhaling|swallow|swallowing|gulp|gulping|blow|blowing|whisper|whispers|whispering|murmur|murmurs|mutter|mutters|grumble|grumbling|groan|groans|moan|moans|grunt|grunts|bab(y|ies)?\\s+cry(ing)?|cry|cries|crying|sob|sobs|sobbing|wail|wailing|sing|sings|singing|upbeat|soft|crowd|audience|traffic|dogs?|door|doorbell|slam|phone|cell";
const eventWords = new RegExp(`\\b(${eventVocab})\\b`, "i");
function stripAudioTags(text) {
	return text
		// Bracketed tags are never dictation: [MUSIC], [MUSIC PLAYING], [BLANK_AUDIO], [SOUND].
		.replace(/\[[^\]]*\]/g, " ")
		// Parenthesized spans: drop only audio-event vocabulary, keep literal speech.
		.replace(/\(([^()]*)\)/g, (match, inner) => eventWords.test(inner.trim()) ? " " : match)
		// Unclosed debris: a tag the decoder never finished closing — drop the
		// tag-prefix words only, never the speech that follows them.
		.replace(new RegExp(`\\(((?:${eventVocab})[,\\s]*)+`, "gi"), " ")
		.replace(/\s{2,}/g, " ")
		.trim();
}
/**
* Load one native Whisper pair; every recording resets VAD and updates its language hint.
* @param config - verified ONNX paths and explicit CPU/VAD limits.
* @returns synchronous inference confined to its dedicated process.
*/
function createTranscriber(config) {
	const sherpa = createRequire(import.meta.url)("sherpa-onnx-node");
	const nativeConfig = {
		featConfig: {
			sampleRate: 16e3,
			featureDim: 80
		},
		modelConfig: {
			whisper: {
				encoder: config.encoder,
				decoder: config.decoder,
				language: "",
				task: "transcribe",
				tailPaddings: -1
			},
			tokens: config.tokens,
			numThreads: config.threads,
			provider: "cpu",
			debug: 0
		}
	};
	const recognizer = new sherpa.OfflineRecognizer(nativeConfig);
	const detector = new sherpa.Vad({
		sileroVad: {
			model: config.vad,
			threshold: config.vadThreshold,
			minSilenceDuration: config.minSilenceSeconds,
			minSpeechDuration: config.minSpeechSeconds,
			maxSpeechDuration: config.segmentSeconds,
			windowSize: 512
		},
		sampleRate: 16e3,
		numThreads: config.threads,
		provider: "cpu",
		debug: 0
	}, config.segmentSeconds + config.minSilenceSeconds + 1);
	// setConfig can force a recognizer re-creation, so it runs only when the
	// language hint actually changes between recordings.
	let currentLanguage = "";
	return (audio, language) => {
		const audioSeconds = validateInput(audio, language, config.maxAudioBytes);
		const pcm = new DataView(audio.buffer, audio.byteOffset + 44, audio.byteLength - 44);
		const samples = Float32Array.from({ length: pcm.byteLength / 2 }, (_, i) => pcm.getInt16(i * 2, true) / 32768);
		const mapped = language === "auto" ? "" : language;
		if (mapped !== currentLanguage) {
			currentLanguage = mapped;
			nativeConfig.modelConfig.whisper.language = mapped;
			recognizer.setConfig(nativeConfig);
		}
		const started = performance.now(), texts = [];
		const maxSegmentSamples = config.segmentSeconds * 16e3;
		if (samples.length <= maxSegmentSamples) {
			// Short dictation: decode the whole clip as one window — Whisper's
			// native training format. VAD segmentation on clips this short risks
			// clipping a weak first word (silero onsets report late), and the
			// silence margins Whisper tags are stripped above.
			const stream = recognizer.createStream();
			stream.acceptWaveform({
				sampleRate: 16e3,
				samples
			});
			recognizer.decode(stream);
			texts.push(stripAudioTags(recognizer.getResult(stream).text.trim()));
		} else {
			// Long recording: VAD segments at sentence/silence boundaries, each
			// within the model's 30 s window, with onset padding restored.
			detector.reset();
			const onsetPadding = Math.round(config.vadOnsetPaddingSeconds * 16e3);
			let isFirstSegment = true;
			const drain = () => {
				while (!detector.isEmpty()) {
					const segment = detector.front(false);
					let speech = segment.samples;
					if (isFirstSegment) {
						isFirstSegment = false;
						const from = Math.max(0, segment.start - onsetPadding);
						if (from < segment.start) {
							const restored = new Float32Array(segment.start - from + speech.length);
							restored.set(samples.subarray(from, segment.start));
							restored.set(speech, segment.start - from);
							speech = restored;
						}
					}
					const stream = recognizer.createStream();
					stream.acceptWaveform({
						sampleRate: 16e3,
						samples: speech
					});
					recognizer.decode(stream);
					texts.push(stripAudioTags(recognizer.getResult(stream).text.trim()));
					detector.pop();
				}
			};
			for (let offset = 0; offset < samples.length; offset += 512) {
				detector.acceptWaveform(samples.subarray(offset, offset + 512));
				drain();
			}
			detector.flush();
			drain();
		}
		return {
			text: texts.filter(Boolean).join(" ").trim(),
			audioSeconds,
			inferenceSeconds: (performance.now() - started) / 1e3
		};
	};
}
//#endregion

//#region lib/types/process-server.js
/** Authenticated loopback transport for one serial native recognizer. */
async function startRecognitionServer(token, maxAudioBytes, transcribe) {
	const expected = Buffer.from(`Bearer ${token}`);
	const server = createServer((request, response) => {
		const reply = (status, value) => {
			response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
		};
		const authorization = Buffer.from(request.headers.authorization ?? "");
		if (authorization.length !== expected.length || !timingSafeEqual(authorization, expected)) {
			request.resume();
			reply(401, { error: "Unauthorized" });
			return;
		}
		const url = new URL(request.url, "http://localhost");
		if (request.method !== "POST" || url.pathname !== "/transcribe") {
			request.resume();
			reply(404, { error: "Unknown endpoint" });
			return;
		}
		const length = Number(request.headers["content-length"]);
		if (!Number.isSafeInteger(length) || length < 46 || length > maxAudioBytes) {
			request.resume();
			reply(413, {
				error: "Invalid speech audio size",
				code: "invalid-input"
			});
			return;
		}
		(async () => {
			try {
				const chunks = [];
				for await (const chunk of request) {
					const bytes = chunk;
					chunks.push(bytes);
				}
				reply(200, transcribe(Buffer.concat(chunks), url.searchParams.get("language") ?? "auto"));
			} catch (error) {
				reply(error instanceof SpeechInputError ? 400 : 500, {
					error: error instanceof Error ? error.message : String(error),
					...error instanceof SpeechInputError ? { code: "invalid-input" } : {}
				});
			}
		})();
	});
	await new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			server.off("error", reject);
			resolve();
		});
	});
	return {
		server,
		port: server.address().port
	};
}
//#endregion

//#region lib/types/worker.js
async function main() {
	const raw = JSON.parse(z.string().parse(process.argv[2]));
	const paths = z.object({
		encoder: z.string().min(1),
		decoder: z.string().min(1),
		tokens: z.string().min(1),
		vad: z.string().min(1)
	}).parse(raw);
	const config = Object.assign(Config(z.record(z.string(), z.unknown()).parse(raw)), paths);
	const token = z.string().regex(/^[a-f0-9]{64}$/).parse(process.env.DSH_SPEECH_TOKEN);
	delete process.env.DSH_SPEECH_TOKEN;
	const { port } = await startRecognitionServer(token, config.maxAudioBytes, createTranscriber(config));
	process.stdout.write(`${JSON.stringify({ port })}\n`);
}
// Run only when spawned as the worker entry (argv[1] is this file); importing
// the module for tests must not start a server or demand a config.
if (process.argv[1] !== void 0 && import.meta.url === pathToFileURL(process.argv[1]).href) {
	main().catch((error) => {
		process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`, () => {
			process.exit(1);
		});
	});
}
export { stripAudioTags };
//#endregion