"""Synthetic provider implementations used exclusively in the isolated SIP smoke test."""

import json
import logging
import math
from array import array
from unittest.mock import patch
from uuid import uuid4

from livekit.agents import AgentServer, cli, llm, stt, tts

import agent


class FixtureSTT(stt.STT):
    def __init__(self):
        super().__init__(capabilities=stt.STTCapabilities(streaming=False, interim_results=False))
        self.turns = iter(["When does the office open?", "Please hold for a moment.", "Can you also check the desk marker?", "What did you find?"])

    async def _recognize_impl(self, buffer, **kwargs):
        text = next(self.turns, "Please end this call.")
        return stt.SpeechEvent(stt.SpeechEventType.FINAL_TRANSCRIPT, request_id=str(uuid4()),
                               alternatives=[stt.SpeechData(language="en-US", text=text)])


class FixtureTTS(tts.TTS):
    def __init__(self):
        super().__init__(capabilities=tts.TTSCapabilities(streaming=False), sample_rate=16000, num_channels=1)

    def synthesize(self, text, *, conn_options):
        return FixtureAudio(tts=self, input_text=text, conn_options=conn_options)


class FixtureAudio(tts.ChunkedStream):
    async def _run(self, output_emitter):
        responses = {"Hello from the test assistant.": (510, 0.65), "The office opens at nine.": (730, 0.65),
                     "I will wait.": (620, 0.6), "I will keep checking while you wait.": (950, 4), "The desk marker is blue.": (1170, 0.8)}
        frequency, duration = responses[self.input_text.strip()]
        rate = 16000
        output_emitter.initialize(request_id=str(uuid4()), sample_rate=rate, num_channels=1, mime_type="audio/pcm")
        output_emitter.push(array("h", (int(9000 * math.sin(2 * math.pi * frequency * i / rate))
                                        for i in range(int(duration * rate)))).tobytes())
        output_emitter.flush()


class FixtureLLM(llm.LLM):
    def chat(self, *, chat_ctx, tools=None, conn_options, **kwargs):
        return FixtureReply(self, chat_ctx=chat_ctx, tools=tools or [], conn_options=conn_options)


class FixtureReply(llm.LLMStream):
    async def _run(self):
        messages = [item.text_content for item in self.chat_ctx.items if isinstance(item, llm.ChatMessage)]
        tool_results = {item.name: item.output for item in self.chat_ctx.items if item.type == "function_call_output"}
        caller = next((text for text in reversed(messages) if text in {"When does the office open?",
                       "Please hold for a moment.", "Can you also check the desk marker?", "What did you find?", "Please end this call."}), None)
        speech, tool = None, None
        if caller == "When does the office open?":
            if "consult_blocking" in tool_results:
                assert "09:00" in tool_results["consult_blocking"]
                speech = "The office opens at nine."
            else:
                tool = ("consult_blocking", {"question": "When does the office open?"})
        elif caller == "Please hold for a moment.":
            speech = "I will wait."
        elif caller == "Can you also check the desk marker?":
            if "consult_background" in tool_results:
                assert "queued" in tool_results["consult_background"]
                speech = "I will keep checking while you wait."
            elif "send_dtmf" in tool_results:
                assert "sent" in tool_results["send_dtmf"]
                tool = ("consult_background", {"question": "Can you check the desk marker?"})
            else:
                tool = ("send_dtmf", {"digits": "2"})
        elif caller == "What did you find?":
            assert any(text and "BLUE-DESK" in text for text in messages), "acknowledged guidance absent from next turn"
            speech = "The desk marker is blue."
        elif caller is None:
            speech = "Hello from the test assistant."
        else:
            tool = ("end_call", {"reason": "Test complete"})
        calls = [] if tool is None else [llm.FunctionToolCall(type="function", name=tool[0],
                                                              arguments=json.dumps(tool[1]), call_id=str(uuid4()))]
        self._event_ch.send_nowait(llm.ChatChunk(id=str(uuid4()), delta=llm.ChoiceDelta(role="assistant", content=speech, tool_calls=calls)))


def pipeline(_policy, _profile):
    return FixtureSTT(), FixtureLLM(), FixtureTTS(), {"en-US": "fixture"}


server = AgentServer(host="0.0.0.0", port=8082, num_idle_processes=1, setup_fnc=agent.prewarm, drain_timeout=5)


@server.rtc_session(agent_name="ppa-outbound")
async def fixture_attempt(ctx):
    with patch.object(agent, "load_pipeline", pipeline):
        try:
            await agent.serve_attempt(ctx)
        except Exception:
            logging.getLogger("smoke").exception("synthetic voice session failed")
            raise
        finally:
            ctx.shutdown(reason="Synthetic voice session complete")


if __name__ == "__main__":
    cli.run_app(server)
