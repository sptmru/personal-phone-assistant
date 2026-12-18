# Russian outbound voice quality

`azure-openrouter-ru@1` is the candidate for a controlled Russian call. It selects Azure STT, Gemini Flash Lite through the configured OpenRouter model, Azure `ru-RU-SvetlanaNeural` TTS and Silero VAD. It uses a fixed Russian introduction that discloses the AI assistant and checks availability. VAD endpointing, Azure segmentation and interruption defaults are the same as in `azure-openrouter@1`. Preemptive LLM and TTS are disabled for the candidate.

Select it for new Russian-only Call Tasks by changing only the `"ru-RU"` entry inside `LIVEKIT_VOICE_PROFILES` to `{"id":"azure-openrouter-ru","version":1}`. Apply the mapping to the API and worker during the controlled window. Keep `VOICE_OPENROUTER_MODEL=google/gemini-3.1-flash-lite` for the comparison. The agent image needs the candidate profile in `voice-agent/profiles.json`. Existing Call Task snapshots name their original version. Routes for English, Armenian and multilingual policies can continue to select `azure-openrouter@1`.

The alternative `deepgram-openrouter-ru@1` swaps only STT for the direct LiveKit Deepgram plugin with Nova-3 and `language="ru"`. Set `DEEPGRAM_API_KEY` in the agent environment to evaluate it. Both Russian profiles still need Azure Speech for TTS and the voice OpenRouter configuration. [LiveKit Agents 1.9.5](https://pypi.org/project/livekit-agents/1.9.5/), [Deepgram plugin 1.9.5](https://pypi.org/project/livekit-plugins-deepgram/1.9.5/), [Deepgram supported languages](https://developers.deepgram.com/docs/models-languages-overview).

## Measure without PSTN

```bash
scratch=$(mktemp -d)
python3 test/livekit-smoke/make-ru-audio.py .env "$scratch"
for profile in azure-openrouter@1 azure-openrouter-ru@1; do
  SMOKE_RU_AUDIO="$scratch" bash test/livekit-smoke/run.sh --ru "$profile" .env
done
rm -rf -- "$scratch"
```

The helper generates synthetic input once using Azure `ru-RU-DmitryNeural`. Both runs reuse those bytes and send 8 kHz, mono PCMU in 20 ms RTP packets. The corpus includes control words, digits, a 600 ms pause, speech attenuated by about 16 dB, and speech over an already audible answer. Omit `SMOKE_RU_AUDIO` for offline eSpeak input. Evaluate eSpeak and neural inputs separately. The Compose project each run owns can dial only its local SIP peer. Only its voice-agent container has provider egress. The benchmark prints its synthetic STT transcript and acoustic timing summary, then removes the disposable database and services. The same loop can exercise `deepgram-openrouter-ru@1` when the key is available.

For a single-parameter experiment, copy `voice-agent/profiles.json`, clone the candidate under a fresh profile ID, and change one field. Use `"preemptiveGeneration": true` to enable speculative LLM generation with TTS still gated. Use `"azureSegmentationSilenceMs": 350` for the Azure segmentation experiment. Make the temporary profile file readable by the worker UID and pass its absolute path as `SMOKE_PROFILES_FILE` when running the benchmark.

The agent emits `voice_timing` records with Call Attempt and turn identifiers, stage timings in milliseconds and interruption status. They contain no audio, transcript text, instructions or tool arguments. `answer_to_server_playout_ms` uses LiveKit SIP's `lk.sip.answerTime` from the SIP answer when available. `sip_active_observed` labels the fallback to the agent's observation. `server_playout_ms` measures from the SDK's end-of-speech anchor to local audio output. `stt_final_after_speech_ms` and `end_of_turn_after_speech_ms` share that anchor and overlap. `llm_first_token_ms` starts with LLM inference and `tts_first_frame_ms` starts with synthesis. Separate provider events include requests with no playout and report recoverable provider errors by component. `transcription_timeout` reports VAD speech still awaiting STT after two seconds, which may subsequently resolve. [LiveKit data hooks and latency fields](https://docs.livekit.io/testing/observability/data/).

The peer measures `firstOutputMs` using energy in decoded PCMU. Its greeting clock starts at SIP 200 OK. For other cases the clock starts after the last input frame. `overlappingOutput` and `lastAudioBeforeInputEndMs` show whether the peer started speaking over audible audio and how long outbound audio remained audible during that input. These readings measure delivery of audio, with recognized text checked independently against the synthetic inputs. They give no evidence of what a handset user heard on PSTN.

## Local results

The comparison used byte-identical neural input and real Azure Speech and OpenRouter requests. The six cases all matched their expected STT text on both profiles. Azure normalized the digits to `7429` and returned the two halves of the paused sentence in a single transcript. The baseline produced no detectable answer to the digits within the 6.5-second observation window in this run.

| Case | Baseline SIP peer, ms | Russian profile SIP peer, ms |
| --- | ---: | ---: |
| Greeting | 1666 | 1257 |
| Birch | 2280 | 2561 |
| Code 7429 | No audio within 6500 | 2041 |
| Blue folder after a pause | 2700 | 2681 |
| Chamomile at low volume | 2340 | 1941 |
| Seasons | 2500 | 2081 |
| Lilac after interruption | 2660 | 2241 |

| Server measure, ms | Baseline | Russian profile |
| --- | ---: | ---: |
| Answer to first greeting audio | 1378 | 940 |
| Final STT after speech, median | 889 | 893 |
| End-of-turn decision after speech, median | 890 | 893 |
| LLM first token, median for voiced replies | 629 | 645 |
| TTS first frame, median for voiced replies | 378 | 47 |
| End of speech to local playout, median for voiced replies | 1986 | 1627 |

In the seasons case the recipient spoke while audio was playing. The prior output stopped 690 ms into the interruption on the baseline and 721 ms into it on the candidate. A new audible response followed, and the candidate transcript contained the completed “Сирень.” reply. Agent audio also overlapped the start of the digits in the candidate run. A second candidate run again matched all six STT cases, with a 446 ms greeting, 2090 ms median peer response and a 730 ms interruption. The greeting is the only provider-path change in the candidate. Reply speed still varied between runs.

With the earlier fixed greeting held constant, enabling speculative LLM generation gave 2490 ms median peer response compared with 2475 ms with it disabled. Shortening Azure segmentation to 350 ms gave 2150 ms median peer response but split “Мне нужен ответ” and “Про синюю папку” into separate turns. Both changes were left out of the candidate. The same six clips synthesized by eSpeak produced more recognition errors, including the control words. Direct Deepgram comparison awaits `DEEPGRAM_API_KEY`.

The synthetic smoke verifies MCP, SIP and RTP, hold, DTMF, cancellation of ongoing speech, transcript sealing and the scoped consultation lifecycle. A Python test also makes the speculative LLM emit a tool call on an incomplete transcript. The tool stays unexecuted, stale context is discarded, and the completed turn uses acknowledged guidance within its deadline. Legacy English and Armenian profiles passed direct Azure synthesis and recognition probes. The local language probes and the SIP tests used synthetic input.

## Owner-approved PSTN check

1. The owner confirms the exact destination, its ownership or recipient consent, the scenario below, one attempt, a 60-second hard cap and the call window. Check there are zero live or uncertain attempts and no unrelated queued tasks. Use a destination allowlist restricted to that number for the window. Keep `ENABLE_INBOUND=false`.
2. Deploy the agent with the candidate profile. Verify the API and worker mapping, the reviewed Twilio trunk and the existing [controlled PSTN procedure](vertical-slice.md#controlled-pstn-acceptance). Enable outbound for the agreed window and submit one fresh `create_call_task` with `languagePolicy.preferred="ru-RU"`, `allowedSwitching=[]`, a unique idempotency key and `executionConstraints.maxDurationSeconds=60`. Set the task deadline within the agreed window. Give the agent permission only to repeat the test phrases and answer the seasons prompt. Instruct it to wait quietly after its last short reply. The recipient hangs up to end the test.
3. After the greeting, say “Контрольное слово — берёза”, then “Код: семь, четыре, два, девять”. Say “Мне нужен ответ”, pause about 600 ms, then continue “про синюю папку”. Say softly “Тихое слово — ромашка”. Say “Расскажите о временах года”. While the longer reply is still audible, interrupt with “Подождите, лучше скажите: сирень”. Allow a short reply and hang up within 60 seconds. Note response delay, missing phrases, which words remained audible after the interruption and whether the agent answered the new request.
4. Wait for the Call Attempt to reach `ended` and the task to finish. Verify one dial, transcript seal, zero rows in `call_attempts` where `state <> 'ended'`, and agreement between the recipient's observations and the transcript evidence. Restore `ENABLE_OUTBOUND=false` and verify the running API and worker both report `false`. A technical `answered` outcome establishes connection only.
