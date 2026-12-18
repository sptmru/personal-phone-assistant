import asyncio
import os
import unittest
import uuid
from types import SimpleNamespace
from unittest.mock import patch
from urllib.parse import urlparse

from livekit import api, rtc
from livekit.agents import AgentSession, StopResponse, llm, stt
from livekit.agents.types import USERDATA_TIMED_TRANSCRIPT, TimedString
from livekit.agents.voice import io
from livekit.plugins import silero

from agent import Evidence, EvidenceOutput, PhoneAgent, TurnTiming, load_pipeline, load_profile


POLICY = {"objective": "Synthetic dialogue", "successCriteria": ["Complete a room test"], "identity": "Test assistant",
          "deadline": "2100-01-01T00:00:00Z", "maxDurationSeconds": 60,
          "voiceModel": "test/synthetic-model", "voiceProfile": {"id": "azure-openrouter", "version": 1}, "sipIdentity": "synthetic-sip",
          "languages": {"preferred": "hy-AM", "allowedSwitching": ["en-US", "ru-RU"]},
          "authority": {"permittedActions": ["send_dtmf:2#"]}}


class VoiceAgentTest(unittest.IsolatedAsyncioTestCase):
    async def test_interruption_evidence_keeps_only_completed_aligned_chunks(self):
        class Sink(io.AudioOutput):
            def __init__(self):
                super().__init__(label="test", capabilities=io.AudioOutputCapabilities(pause=False))

            async def capture_frame(self, frame):
                await super().capture_frame(frame)

            def flush(self):
                super().flush()

            def clear_buffer(self):
                self.on_playback_finished(playback_position=1.2, interrupted=True)

        evidence = Evidence()
        output = EvidenceOutput(Sink(), evidence)
        frame = rtc.AudioFrame.create(24000, 1, 480)
        frame.userdata[USERDATA_TIMED_TRANSCRIPT] = [
            TimedString("First completed sentence. ", start_time=0),
            TimedString("Cut short. ", start_time=1),
            TimedString("Never played.", start_time=2),
        ]
        await output.capture_frame(frame)
        output.flush()
        output.clear_buffer()
        await output.wait_for_playout()
        self.assertEqual([item["text"] for item in evidence.segments], ["First completed sentence."])

    async def test_timing_contains_only_measurements_and_ids(self):
        timing = TurnTiming("attempt", "azure-openrouter-ru@1")
        with patch("agent.time.time", return_value=2), self.assertLogs("ppa.voice.timing") as logs:
            timing.answered({"lk.sip.answerTime": "1800"})
            speech = SimpleNamespace(id="speech", interrupted=True, scheduled=True, chat_items=[
                llm.ChatMessage(role="assistant", content=["private assistant speech"], interrupted=True,
                                metrics={"e2e_latency": 1.1, "llm_node_ttft": 0.3, "tts_node_ttfb": 0.4}),
            ])
            timing.greeting_id = speech.id
            timing.playback_started(speech, 2.1)
            timing.playback_started(speech, 2.2)
            timing.user_turn(llm.ChatMessage(role="user", content=["private recipient speech"],
                                            metrics={"transcription_delay": 0.4, "end_of_turn_delay": 0.5}))
            timing.speech_done(speech)
        records = [record.voice_timing for record in logs.records]
        self.assertEqual(len(records), 3)
        self.assertEqual(records[0]["answer_to_server_playout_ms"], 300)
        self.assertEqual(records[1]["stt_final_after_speech_ms"], 400)
        self.assertEqual(records[1]["end_of_turn_after_speech_ms"], 500)
        self.assertEqual(records[2]["server_playout_ms"], 1100)
        self.assertEqual(records[2]["llm_first_token_ms"], 300)
        self.assertEqual(records[2]["tts_first_frame_ms"], 400)
        self.assertNotIn("private", str(records))

    async def test_transcript_reuses_ids_and_omits_interrupted_playout(self):
        evidence = Evidence()
        evidence.add("recipient", "Synthetic first turn", "final-stt-1")
        evidence.add("recipient", "Synthetic first turn", "final-stt-1")
        evidence.assistant(llm.ChatMessage(role="assistant", content=["Generated and interrupted"], interrupted=True,
                                           metrics={"started_speaking_at": 10.0}))
        evidence.assistant(llm.ChatMessage(role="assistant", content=["Never played"]))
        evidence.assistant(llm.ChatMessage(role="assistant", content=["Played synthetic response"],
                                           metrics={"started_speaking_at": 12.0}))
        calls = []

        class Control:
            async def send(self, action, **data):
                calls.append((action, data))
                if len(calls) == 1:
                    raise TimeoutError("synthetic lost HTTP response")

        with self.assertRaises(TimeoutError):
            await evidence.flush(Control())
        await evidence.flush(Control(), seal=True)
        self.assertEqual(calls[0], calls[1])
        self.assertEqual(calls[-1], ("transcript", {"first": 3, "segments": [], "seal": 2}))
        self.assertEqual(evidence.segments, [
            {"id": "segment-1", "speaker": "recipient", "text": "Synthetic first turn"},
            {"id": "segment-2", "speaker": "agent", "text": "Played synthetic response"},
        ])

    async def test_direct_voice_plugins_construct_without_provider_requests(self):
        with patch.dict(os.environ, {"AZURE_SPEECH_KEY": "synthetic", "AZURE_SPEECH_REGION": "eastus",
                                     "VOICE_OPENROUTER_MODEL": "test/synthetic-model", "VOICE_OPENROUTER_API_KEY": "synthetic"}):
            stt, model, tts, voices = load_pipeline(POLICY)
            self.assertEqual(set(voices), {"en-US", "ru-RU", "hy-AM"})
            self.assertEqual(voices["hy-AM"], "hy-AM-AnahitNeural")
            self.assertEqual(model.model, "test/synthetic-model")
            self.assertIsNotNone(silero.VAD.load())
            agent = PhoneAgent(POLICY, None, SimpleNamespace(remote_participants={}), tts, voices)
            self.assertFalse(agent.can_speak())
            self.assertEqual({tool.id for tool in agent.tools}, {"send_dtmf", "consult_blocking", "consult_background", "end_call"})
            await asyncio.gather(stt.aclose(), model.aclose(), tts.aclose())

    async def test_versioned_russian_profiles_keep_legacy_single_locale_routes(self):
        env = {"AZURE_SPEECH_KEY": "synthetic", "AZURE_SPEECH_REGION": "eastus",
               "VOICE_OPENROUTER_API_KEY": "synthetic", "DEEPGRAM_API_KEY": "synthetic"}
        cases = [
            ("azure-openrouter", "en-US", "en-US-JennyNeural", False),
            ("azure-openrouter", "hy-AM", "hy-AM-AnahitNeural", False),
            ("azure-openrouter", "ru-RU", "ru-RU-SvetlanaNeural", False),
            ("azure-openrouter-ru", "ru-RU", "ru-RU-SvetlanaNeural", True),
            ("deepgram-openrouter-ru", "ru-RU", "ru-RU-SvetlanaNeural", True),
        ]
        with patch.dict(os.environ, env):
            for profile, locale, voice, static_greeting in cases:
                with self.subTest(profile=profile, locale=locale):
                    policy = {**POLICY, "voiceProfile": {"id": profile, "version": 1},
                              "languages": {"preferred": locale, "allowedSwitching": []}}
                    recognizer, model, synthesizer, voices = load_pipeline(policy)
                    self.assertEqual(voices, {locale: voice})
                    self.assertEqual("greeting" in load_profile(policy), static_greeting)
                    if profile.startswith("deepgram"):
                        self.assertEqual(recognizer.model, "nova-3")
                    await asyncio.gather(recognizer.aclose(), model.aclose(), synthesizer.aclose())
            with patch.dict(os.environ, {"DEEPGRAM_API_KEY": ""}):
                with self.assertRaisesRegex(ValueError, "DEEPGRAM_API_KEY"):
                    load_pipeline(policy)

    async def test_guidance_is_applied_once_on_a_live_recipient_turn(self):
        class Control:
            async def send(self, action, **data):
                self.action = action
                return {"active": True}

        control = Control()
        agent = PhoneAgent(POLICY, control, SimpleNamespace(remote_participants={}), None, {"hy-AM": "test-voice"})
        agent.can_speak = lambda: True
        agent.guidance = {"current": {"deadline": "2100-01-01T00:00:00Z", "guidance": "Synthetic guidance"},
                          "late": {"deadline": "2000-01-01T00:00:00Z", "guidance": "Expired data"}}
        ctx = llm.ChatContext()
        new_input = llm.ChatMessage(role="user", content=["Synthetic recipient turn"])
        await agent.on_user_turn_completed(ctx, new_input)
        await agent.on_user_turn_completed(ctx, new_input)
        self.assertEqual(len(ctx.items), 1)
        self.assertEqual(ctx.items[0].role, "user")
        self.assertIn("Synthetic guidance", ctx.items[0].text_content)
        self.assertNotIn("Expired data", ctx.items[0].text_content)
        self.assertFalse(agent.guidance)

    async def test_preflight_cannot_execute_stale_tools_and_guidance_refreshes_reply(self):
        transcriptions = asyncio.Queue()
        attempted_early = asyncio.Event()
        ran_committed_tool = asyncio.Event()
        calls = []

        class Control:
            async def send(self, action, **data):
                calls.append((action, data.get("question")))
                if action == "heartbeat":
                    return {"active": True}
                if data.get("question") == "Confirmed request":
                    ran_committed_tool.set()
                return {"status": "queued"}

        class AgentWithPreflight(PhoneAgent):
            async def stt_node(self, audio, model_settings):
                while True:
                    yield await transcriptions.get()

            async def llm_node(self, chat_ctx, tools, model_settings):
                texts = [item.text_content for item in chat_ctx.items if isinstance(item, llm.ChatMessage)]
                if any(item.type == "function_call_output" for item in chat_ctx.items):
                    yield "Acknowledged."
                    return
                if texts[-1] == "Incomplete request":
                    question = "Must not run"
                elif not any(text and "fresh guidance" in text for text in texts):
                    # The final STT event can start another speculative generation before the hook.
                    question = "Stale context"
                else:
                    self.test_case.assertFalse(any(text and "expired guidance" in text for text in texts))
                    question = "Confirmed request"
                yield llm.ChatChunk(id=str(uuid.uuid4()), delta=llm.ChoiceDelta(role="assistant", tool_calls=[
                    llm.FunctionToolCall(type="function", name="consult_background", call_id=str(uuid.uuid4()),
                                         arguments='{"question":"' + question + '"}'),
                ]))
                if question == "Must not run":
                    attempted_early.set()

        with patch.dict(os.environ, {"AZURE_SPEECH_KEY": "synthetic", "AZURE_SPEECH_REGION": "eastus",
                                     "VOICE_OPENROUTER_API_KEY": "synthetic"}):
            recognizer, model, tts, voices = load_pipeline(POLICY)
        agent = AgentWithPreflight({**POLICY, "consultBlockingMs": 500}, Control(),
                                  SimpleNamespace(remote_participants={}), tts, voices)
        agent.test_case = self
        agent.can_speak = lambda: True
        session = AgentSession(stt=recognizer, llm=model, vad=silero.VAD.load(),
                               turn_handling={"turn_detection": "vad", "preemptive_generation": {"enabled": True}})
        session.output.set_audio_enabled(False)
        try:
            await session.start(agent, record=False, session_host=False)
            transcriptions.put_nowait(stt.SpeechEvent(stt.SpeechEventType.PREFLIGHT_TRANSCRIPT,
                alternatives=[stt.SpeechData(language="hy-AM", text="Incomplete request")]))
            await asyncio.wait_for(attempted_early.wait(), 4)
            await asyncio.sleep(0.1)
            self.assertEqual(calls, [])
            agent.guidance = {"live": {"deadline": POLICY["deadline"], "guidance": "fresh guidance"},
                              "expired": {"deadline": "2000-01-01T00:00:00Z", "guidance": "expired guidance"}}
            transcriptions.put_nowait(stt.SpeechEvent(stt.SpeechEventType.FINAL_TRANSCRIPT,
                alternatives=[stt.SpeechData(language="hy-AM", text="Complete request with a different ending")]))
            await asyncio.wait_for(ran_committed_tool.wait(), 4)
            self.assertEqual(calls, [("heartbeat", None), ("consult", "Confirmed request")])
            self.assertFalse(agent.guidance)
        finally:
            await session.aclose()
            await asyncio.gather(recognizer.aclose(), model.aclose(), tts.aclose())

    async def test_successful_end_call_stops_the_current_and_late_turns(self):
        events = []

        class Control:
            async def send(self, action, **data):
                events.append((action, data))
                return {"accepted": True}

        async def playout():
            events.append("playout")

        agent = PhoneAgent(POLICY, Control(), SimpleNamespace(remote_participants={}), None, {"hy-AM": "test-voice"})
        with self.assertRaises(StopResponse):
            await agent.end_call(SimpleNamespace(wait_for_playout=playout), " Test complete ")
        self.assertEqual(events, ["playout", ("stop", {"reason": "Test complete"})])
        self.assertTrue(agent.closed)
        with self.assertRaises(StopResponse):
            await agent.on_user_turn_completed(llm.ChatContext(), llm.ChatMessage(role="user", content=["Late speech"]))

    @unittest.skipUnless(os.environ.get("LIVEKIT_ROOM_TEST_URL"), "optional isolated LiveKit room")
    async def test_synthetic_livekit_room_dtmf_and_rpc(self):
        url = os.environ["LIVEKIT_ROOM_TEST_URL"]
        self.assertIn(urlparse(url).hostname, ("localhost", "127.0.0.1", "livekit"))
        name = f"ppa-test-{uuid.uuid4()}"
        key = os.environ["LIVEKIT_API_KEY"]
        secret = os.environ["LIVEKIT_API_SECRET"]
        sender, receiver = rtc.Room(), rtc.Room()
        incoming = asyncio.get_running_loop().create_future()

        @receiver.on("sip_dtmf_received")
        def dtmf(event):
            if not incoming.done():
                incoming.set_result((event.code, event.digit))

        async def rpc(data):
            return f"ack:{data.payload}"

        def token(identity):
            grants = api.VideoGrants(room_join=True, room=name)
            return api.AccessToken(key, secret).with_identity(identity).with_grants(grants).to_jwt()

        try:
            await receiver.connect(url, token("receiver"))
            receiver.local_participant.register_rpc_method("test.reply", rpc)
            await sender.connect(url, token("sender"))
            async with asyncio.timeout(7):
                while "receiver" not in sender.remote_participants or "sender" not in receiver.remote_participants:
                    await asyncio.sleep(0.1)
            self.assertEqual(await sender.local_participant.perform_rpc(destination_identity="receiver", method="test.reply",
                                                                        payload="synthetic", response_timeout=3), "ack:synthetic")
            await sender.local_participant.publish_dtmf(code=2, digit="2")
            self.assertEqual(await asyncio.wait_for(incoming, 5), (2, "2"))
        finally:
            await sender.disconnect()
            await receiver.disconnect()
            await asyncio.sleep(0.25)
