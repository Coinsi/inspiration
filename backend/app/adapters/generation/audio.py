"""Native text-to-audio routes and the models exposed in the shared provider directory."""

import base64
import uuid

from app.adapters.contracts import GenerationResult, JobHandle, Output
from app.adapters.generation.provider_media import JsonMedia, path_segment
from app.core.errors import CapabilityUnsupported, ProviderError
from app.core.localization import label_ref, msg

AUDIO_LABELS = {
    "music": label_ref("generation.mediaMusic"),
    "speech": label_ref("generation.mediaSpeech"),
    "sfx": label_ref("generation.mediaSfx"),
}
INSTRUMENTAL = {"instrumental": ["自动", "纯音乐"]}


def decode_audio(value):
    if isinstance(value, str) and value:
        try:
            return base64.b64decode(value, validate=True)
        except ValueError:
            pass
    raise ProviderError(msg("generation.invalidAudioData"))


class Audio(JsonMedia):
    modality = "audio"
    max_response_bytes = 64 * 1024 * 1024
    timeout = 600
    options = {}
    prompt_limit = None

    def validate_request(self, req):
        super().validate_request(req)
        if self.prompt_limit and len(req.prompt) > self.prompt_limit:
            raise CapabilityUnsupported(msg("generation.audioPromptLimit", limit=self.prompt_limit))

    def __init_subclass__(cls):
        super().__init_subclass__()
        cls.allowed_parameters = set(cls.options)

    def result_urls(self, state, urls):
        if not isinstance(urls, list) or len(urls) > 8:
            raise ProviderError(msg("generation.invalidAudioResults"))
        result = self.progress(state, next(iter(urls), None))
        if result.status == "succeeded":
            result.outputs = [self._output(url) for url in urls]
        return result


class SyncAudio(Audio):
    resumable = False

    def submit(self, req):
        self.validate_request(req)
        data = self.synthesize(req)
        if not isinstance(data, bytes) or not data:
            raise ProviderError(msg("generation.noAudioReturned"))
        return JobHandle(external_job_id="sync-" + uuid.uuid4().hex, raw={"data": data})

    def poll(self, handle):
        return GenerationResult(
            status="succeeded", outputs=[Output(type="audio", data=handle.raw["data"])]
        )


class MiniMaxMusic(SyncAudio):
    name = "minimax_music"
    models = ("music-3.0", "music-2.6")
    docs = "https://platform.minimax.io/docs/api-reference/music-generation"
    options = INSTRUMENTAL

    def hex_audio(self, path, body):
        reply = self._request("POST", path, json={**body, "output_format": "hex"})
        if (reply.get("base_resp") or {}).get("status_code") != 0:
            raise ProviderError(msg("generation.minimaxAudioFailed"))
        try:
            return bytes.fromhex(reply["data"]["audio"])
        except (TypeError, ValueError, KeyError):
            raise ProviderError(msg("generation.minimaxInvalidAudio")) from None

    def synthesize(self, req):
        instrumental = req.provider_params.get("instrumental") == "纯音乐"
        return self.hex_audio(
            "/music_generation",
            {
                "model": self.config["model"],
                "prompt": req.prompt,
                "is_instrumental": instrumental,
                "lyrics_optimizer": not instrumental,
            },
        )


class MiniMaxSpeech(MiniMaxMusic):
    name = "minimax_speech"
    models = ("speech-2.8-hd", "speech-2.8-turbo")
    docs = "https://platform.minimax.io/docs/api-reference/speech-t2a-http"
    options = {"voice": ["male-qn-qingse", "female-shaonv"]}

    def synthesize(self, req):
        return self.hex_audio(
            "/t2a_v2",
            {
                "model": self.config["model"],
                "text": req.prompt,
                "voice_setting": {
                    "voice_id": req.provider_params.get("voice", self.options["voice"][0])
                },
                "audio_setting": {"format": "mp3"},
            },
        )


class ElevenLabsMusic(SyncAudio):
    name = "elevenlabs_music"
    models = ("music_v2_5", "music_v2", "music_v1")
    docs = "https://elevenlabs.io/docs/api-reference/music/compose"
    options = INSTRUMENTAL

    def _headers(self):
        return {"xi-api-key": self.token}

    def synthesize(self, req):
        return self._request(
            "POST",
            "/music",
            binary=True,
            json={
                "model_id": self.config["model"],
                "prompt": req.prompt,
                "force_instrumental": req.provider_params.get("instrumental") == "纯音乐",
            },
        )


class ElevenLabsSpeech(ElevenLabsMusic):
    name = "elevenlabs_speech"
    models = ("eleven_multilingual_v2", "eleven_flash_v2_5")
    docs = "https://elevenlabs.io/docs/api-reference/text-to-speech/convert"
    options = {"voice": ["JBFqnCBsd6RMkjVDRZzb"]}

    def synthesize(self, req):
        voice = req.provider_params.get("voice", self.options["voice"][0])
        return self._request(
            "POST",
            "/text-to-speech/" + path_segment(voice),
            binary=True,
            json={"model_id": self.config["model"], "text": req.prompt},
        )


class ElevenLabsSfx(ElevenLabsMusic):
    name = "elevenlabs_sfx"
    models = ("eleven_text_to_sound_v3", "eleven_text_to_sound_v2")
    docs = "https://elevenlabs.io/docs/api-reference/text-to-sound-effects/convert"
    options = {}

    def synthesize(self, req):
        return self._request(
            "POST",
            "/sound-generation",
            binary=True,
            json={"model_id": self.config["model"], "text": req.prompt},
        )


class GoogleMusic(SyncAudio):
    name = "google_music"
    models = ("lyria-3.5", "lyria-3-clip-preview")
    docs = "https://ai.google.dev/gemini-api/docs/music-generation"

    def _headers(self):
        return {"x-goog-api-key": self.token, "Api-Revision": "2026-05-20"}

    def synthesize(self, req):
        reply = self._request(
            "POST",
            "/v1beta/interactions",
            json={
                "model": self.config["model"],
                "input": req.prompt,
                "store": False,
            },
        )
        for step in reply.get("steps", []):
            if step.get("type") == "model_output":
                for part in step.get("content", []):
                    if part.get("type") == "audio":
                        return decode_audio(part.get("data"))
        raise ProviderError(msg("generation.lyriaTrackMissing"))


class MurekaMusic(Audio):
    name = "mureka_music"
    models = ("mureka-9.5",)
    docs = "https://platform.mureka.ai/docs/api/operations/post-v1-instrumental-generate.html"

    prompt_limit = 1024

    def submission(self, req):
        return "/instrumental/generate", {**self.body(req), "n": 1}

    def accepted(self, reply, path):
        return self.handle(reply.get("id"))

    def poll(self, handle):
        data = self._request("GET", "/instrumental/query/" + path_segment(handle.external_job_id))
        status = data.get("status")
        if status in ("preparing", "streaming"):
            return GenerationResult(status="running")
        if status == "timeouted":
            raise ProviderError(msg("generation.upstreamTimedOut"))
        return self.result_urls(status, [item.get("url") for item in data.get("choices") or []])


class AtlasMusic(Audio):
    name = "atlas_music"
    models = ("suno/chirp-v5",)
    docs = "https://www.atlascloud.ai/docs/models/audio"
    options = INSTRUMENTAL

    def submission(self, req):
        return "/model/generateAudio", {
            "model": self.config["model"],
            "prompt": req.prompt,
            "instrumental": req.provider_params.get("instrumental") == "纯音乐",
        }

    def accepted(self, reply, path):
        return self.handle((reply.get("data") or {}).get("id"))

    def poll(self, handle):
        reply = self._request("GET", "/model/prediction/" + path_segment(handle.external_job_id))
        data = reply.get("data") or {}
        return self.result_urls(data.get("status"), data.get("outputs") or [])


class AtlasSpeech(AtlasMusic):
    name = "atlas_speech"
    models = ("bytedance/seed-audio-1.0",)
    options = {}

    def submission(self, req):
        return "/model/generateAudio", {
            "model": self.config["model"],
            "text": req.prompt,
            "format": "mp3",
        }


class SoniloMusic(Audio):
    name = "sonilo_music"
    models = ("text-to-music",)
    docs = "https://platform.sonilo.com/docs/api/text-to-music"

    def submit(self, req):
        self.validate_request(req)
        music = self.name == "sonilo_music"
        body = {"mode": "async", "output_format": "mp3"} if music else {"audio_format": "mp3"}
        body["prompt"] = req.prompt
        if self.config["model"] not in self.models:
            raise CapabilityUnsupported(msg("generation.soniloService"))
        reply = self._request(
            "POST", "/" + self.models[0], files={k: (None, v) for k, v in body.items()}
        )
        return self.handle(reply.get("task_id"))

    def poll(self, handle):
        data = self._request("GET", "/tasks/" + path_segment(handle.external_job_id))
        return self.result_urls(
            data.get("status"), [item.get("url") for item in data.get("audio") or []]
        )


class SoniloSfx(SoniloMusic):
    prompt_limit = 2000
    name = "sonilo_sfx"
    models = ("text-to-sfx",)
    docs = "https://platform.sonilo.com/docs/api/text-to-sfx"


class StepFunMusic(Audio):
    name = "stepfun_music"
    models = ("step-music",)
    docs = "https://huggingface.co/spaces/stepfun-ai/StepAudio-3-Music"
    options = INSTRUMENTAL

    def submission(self, req):
        return "/audio/music/submit", {
            "model_id": self.config["model"],
            "caption": req.prompt,
            "task": "text_to_music",
            "sample_rate": 44100,
            "bit_rate": 192,
            "response_format": "mp3",
            "instrumental": req.provider_params.get("instrumental") == "纯音乐",
        }

    def accepted(self, reply, path):
        return self.handle(reply.get("task_id"))

    def poll(self, handle):
        reply = self._request(
            "POST", "/audio/music/query", json={"task_id": handle.external_job_id}
        )
        if reply.get("status") == "SUCCESS":
            return GenerationResult(
                status="succeeded",
                outputs=[Output(type="audio", data=decode_audio(reply.get("audio")))],
            )
        return self.progress(reply.get("status"))


class StepFunSpeech(SyncAudio):
    name = "stepfun_speech"
    models = ("stepaudio-3-tts",)
    docs = "https://platform.stepfun.com/cookbook/stepaudio-3-tts"
    options = {"voice": ["zixinnansheng"]}

    def synthesize(self, req):
        return self._request(
            "POST",
            "/audio/speech",
            binary=True,
            json={
                "model": self.config["model"],
                "input": req.prompt,
                "response_format": "wav",
                "voice": req.provider_params.get("voice", self.options["voice"][0]),
            },
        )


AUDIO_ADAPTERS = (
    MiniMaxMusic,
    MiniMaxSpeech,
    ElevenLabsMusic,
    ElevenLabsSpeech,
    ElevenLabsSfx,
    GoogleMusic,
    MurekaMusic,
    AtlasMusic,
    AtlasSpeech,
    SoniloMusic,
    SoniloSfx,
    StepFunMusic,
    StepFunSpeech,
)
