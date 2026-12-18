import asyncio
import os
import unittest
import uuid
from types import SimpleNamespace
from unittest.mock import patch
from urllib.parse import urlparse

from livekit import api, rtc
from livekit.agents import llm
from livekit.plugins import silero

from agent import Evidence, PhoneAgent, load_pipeline


POLICY = {"objective": "Synthetic dialogue", "successCriteria": ["Complete a room test"], "identity": "Test assistant",
          "deadline": "2100-01-01T00:00:00Z", "maxDurationSeconds": 60,
          "voiceModel": "test/synthetic-model", "voiceProfile": {"id": "azure-openrouter", "version": 1}, "sipIdentity": "synthetic-sip",
          "languages": {"preferred": "hy-AM", "allowedSwitching": ["en-US", "ru-RU"]},
          "authority": {"permittedActions": ["send_dtmf:2#"]}}


class VoiceAgentTest(unittest.IsolatedAsyncioTestCase):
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
