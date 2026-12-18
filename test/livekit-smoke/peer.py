"""One test-only SIP callee with PCMU audio. All addresses are on the isolated Compose network."""

import audioop
import io
import json
import os
import re
import select
import socket
import struct
import subprocess
import time
import wave
from array import array
from collections import Counter, deque
from pathlib import Path


UTTERANCES = ["When does the office open?", "Please hold for a moment.", "Can you also check the desk marker?", "What did you find?", "Please end this call."]
EXPECTED_TONES = [510, 730, 620, 950, 1170]


def speech(text, language="en"):
    wav = subprocess.check_output(["espeak-ng", "--stdout", "-v", language, "-s", "150", text])
    with wave.open(io.BytesIO(wav), "rb") as source:
        pcm, _ = audioop.ratecv(source.readframes(source.getnframes()), 2, 1, source.getframerate(), 8000, None)
    frames = audioop.lin2ulaw(pcm, 2)
    return pcmu_packets(frames, trim=language == "ru")


def pcmu_packets(frames, trim=False, gain=1):
    frames = frames.ljust((len(frames) + 159) // 160 * 160, b"\xff")
    packets = [frames[i:i + 160] for i in range(0, len(frames), 160)]
    if trim:
        voiced = [i for i, packet in enumerate(packets) if audioop.rms(audioop.ulaw2lin(packet, 2), 2) > 160]
        packets = packets[max(0, voiced[0] - 1):voiced[-1] + 1]
    return [audioop.lin2ulaw(audioop.mul(audioop.ulaw2lin(packet, 2), 2, gain), 2)
            for packet in packets] if gain != 1 else packets


class RussianScenario:
    def __init__(self):
        self.cases = json.loads(Path("/fixture/ru-corpus.json").read_text())
        self.packets = []
        self.second_part_ms = {}
        for case in self.cases:
            audio_dir = os.environ.get("SMOKE_RU_AUDIO")
            if audio_dir:
                parts = [pcmu_packets(Path(audio_dir, f"{case['id']}-{index}.pcmu").read_bytes(),
                                      trim=True, gain=case.get("gain", 1))
                         for index, _ in enumerate(case["say"])]
            else:
                parts = [speech(text, "ru") for text in case["say"]]
                if gain := case.get("gain"):
                    parts = [pcmu_packets(b"".join(packets), gain=gain) for packets in parts]
            packets = parts[0]
            if len(parts) > 1:
                self.second_part_ms[case["id"]] = len(packets) * 20 + case["pauseMs"]
                packets += [b"\xff" * 160] * (case["pauseMs"] // 20) + parts[1]
            self.packets.append(packets)
        self.answered = None
        self.case = -1
        self.last_loud = None
        self.burst = None
        self.loud_frames = 0
        self.results = [{"id": "greeting"}]
        self.bursts = []

    def at(self, now):
        return round((now - self.answered) * 1000)

    def audio(self, now, pcm):
        if self.answered is None or audioop.rms(pcm, 2) <= 210:
            self.loud_frames = 0
            return
        if self.last_loud is None or now - self.last_loud > 0.26:
            self.burst = {"first": self.at(now), "last": self.at(now)}
            self.loud_frames = 0
        self.last_loud = now
        self.loud_frames += 1
        if self.loud_frames == 2 and self.burst not in self.bursts:
            self.bursts.append(self.burst)
        self.burst["last"] = self.at(now)

    def next(self, now, pending):
        row = self.results[-1]
        if pending or self.answered is None:
            return False
        if self.case >= 0 and "inputEnd" not in row:
            row["inputEnd"] = self.at(now)
        anchor = row.get("inputEnd", 0)
        reply = next((burst for burst in self.bursts if burst["first"] >= anchor), None)
        next_case = self.case + 1
        barge = next_case < len(self.cases) and self.cases[next_case].get("interruptMs")
        # If the previous response is missing, still exercise the next input.
        elapsed = self.at(now)
        if barge:
            ready = reply and elapsed >= reply["first"] + barge
        else:
            ready = reply and self.last_loud is not None and now - self.last_loud >= 1.4
        if not ready and elapsed < anchor + 6500:
            return False
        row["firstOutputMs"] = reply["first"] - anchor if reply else None
        if self.case >= 0:
            row["audioDuringInput"] = any(row["inputStart"] <= burst["first"] < anchor for burst in self.bursts)
            if row["overlappingOutput"]:
                row["lastAudioBeforeInputEndMs"] = max(
                    (min(burst["last"], anchor) - row["inputStart"] for burst in self.bursts
                     if burst["first"] < anchor and burst["last"] >= row["inputStart"]), default=None)
        if next_case == len(self.cases):
            return True
        self.case = next_case
        case_id = self.cases[self.case]["id"]
        row = {"id": case_id, "inputStart": elapsed,
               "overlappingOutput": self.last_loud is not None and now - self.last_loud < 0.16}
        if case_id in self.second_part_ms:
            row["secondPartStart"] = elapsed + self.second_part_ms[case_id]
        self.results.append(row)
        pending.extend(self.packets[self.case])
        return False


def signal_response(lines, tag, body):
    headers = [line for line in lines[1:] if line.lower().startswith(("via:", "from:", "to:", "call-id:", "cseq:"))]
    headers = [line + ";tag=fixture-callee" if line.lower().startswith("to:") and ";tag=" not in line else line for line in headers]
    if body:
        headers += [f"Contact: <sip:fixture@{tag}:15070>", "Content-Type: application/sdp"]
    return "\r\n".join(["SIP/2.0 200 OK", *headers, f"Content-Length: {len(body)}", "", body]).encode()


def run():
    quality = RussianScenario() if os.environ.get("SMOKE_RU_PROFILE") else None
    utterances = [] if quality else [speech(text) for text in UTTERANCES]
    ip = socket.gethostbyname(socket.gethostname())
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as signal, socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as media:
        signal.bind(("0.0.0.0", 15070))
        media.bind(("0.0.0.0", 15072))
        Path("/tmp/peer-ready").touch()
        print("SIP fixture ready", flush=True)
        media_peer = None
        pending = deque()
        counts = Counter()
        invited = set()
        digits = set()
        stage = seq = 0
        acknowledged = False
        hangup = None
        next_frame = time.monotonic()
        schedule = None
        quiet_window = None
        deadline = next_frame + 110
        while time.monotonic() < deadline:
            wait = min(0.01, max(0, next_frame - time.monotonic())) if acknowledged else 0.01
            for fd in select.select([signal, media], [], [], wait)[0]:
                raw, sender = fd.recvfrom(65536)
                if fd is signal:
                    lines = raw.decode().split("\r\n")
                    method = lines[0].split()[0]
                    if method == "ACK":
                        if not acknowledged:
                            next_frame = time.monotonic()
                        acknowledged = True
                    elif method == "INVITE":
                        assert lines[0].startswith("INVITE sip:+12025550144@")
                        invited.add(next(line for line in lines if line.lower().startswith("call-id:")))
                        assert len(invited) == 1, "duplicate call"
                        remote_ip = re.search(r"^c=IN IP4 (\S+)", raw.decode(), re.MULTILINE)[1]
                        remote_port = int(re.search(r"^m=audio (\d+)", raw.decode(), re.MULTILINE)[1])
                        media_peer = (remote_ip, remote_port)
                        sdp = (f"v=0\r\no=fixture 1 1 IN IP4 {ip}\r\ns=IVR\r\nc=IN IP4 {ip}\r\nt=0 0\r\n"
                               "m=audio 15072 RTP/AVP 0 101\r\na=rtpmap:0 PCMU/8000\r\n"
                               "a=rtpmap:101 telephone-event/8000\r\na=fmtp:101 0-15\r\na=sendrecv\r\n")
                        signal.sendto(signal_response(lines, ip, sdp), sender)
                        if quality and quality.answered is None:
                            quality.answered = time.monotonic()
                            headers = dict((line.split(":", 1)[0].lower(), line.split(":", 1)[1].strip())
                                           for line in lines[1:] if ":" in line)
                            contact = re.search(r"<([^>]+)>", headers["contact"])[1]
                            bye = "\r\n".join([
                                f"BYE {contact} SIP/2.0", f"Via: SIP/2.0/UDP {ip}:15070;branch=z9hG4bK-quality-bye",
                                "Max-Forwards: 70", f"From: {headers['to']};tag=fixture-callee",
                                f"To: {headers['from']}", f"Call-ID: {headers['call-id']}", "CSeq: 1 BYE",
                                "Content-Length: 0", "", "",
                            ]).encode()
                            hangup = (bye, sender)
                    elif method == "BYE":
                        signal.sendto(signal_response(lines, ip, ""), sender)
                        if quality:
                            print(json.dumps({"callee": quality.results, "audioBursts": quality.bursts}), flush=True)
                            assert acknowledged and quality.case == len(quality.cases) - 1, "early hangup"
                            return
                        assert acknowledged and stage == len(EXPECTED_TONES), (stage, counts)
                        assert digits == {2}, digits
                        print("SIP ACK, five decoded tones, RTP DTMF 2, hold interval, BYE and 200 OK verified", flush=True)
                        return
                    elif method == "SIP/2.0" and quality and any(line.lower() == "cseq: 1 bye" for line in lines):
                        assert lines[0].startswith("SIP/2.0 200"), lines[0]
                        print(json.dumps({"callee": quality.results, "audioBursts": quality.bursts}), flush=True)
                        return
                elif len(raw) >= 16 and (raw[1] & 127) == 101:
                    digits.add(raw[12])
                elif len(raw) >= 172 and (raw[1] & 127) == 0:
                    pcm = audioop.ulaw2lin(raw[12:], 2)
                    if quality:
                        quality.audio(time.monotonic(), pcm)
                        continue
                    if audioop.rms(pcm, 2) > 1600:
                        if quiet_window is not None:
                            assert not quiet_window[0] <= time.monotonic() <= quiet_window[1], "unexpected audio during hold"
                        frame = array("h", pcm)
                        frequency = audioop.cross(pcm, 2) * 4000 / len(frame)
                        if stage < len(EXPECTED_TONES) and abs(frequency - EXPECTED_TONES[stage]) < 70:
                            counts[stage] += 1
                            if counts[stage] == 8:
                                print(f"Decoded tone {EXPECTED_TONES[stage]} Hz", flush=True)
                                if stage < len(utterances):
                                    now = time.monotonic()
                                    if stage == 2:
                                        quiet_window = (now + 0.9, now + 2.9)
                                    pause = {2: 3.1, 3: 0.25}.get(stage, 0.9)
                                    schedule = (now + pause, utterances[stage])
                                stage += 1
            now = time.monotonic()
            if quality and acknowledged and hangup and quality.next(now, pending):
                signal.sendto(*hangup)
                hangup = None
            if schedule and now >= schedule[0]:
                pending.extend(schedule[1])
                schedule = None
            if acknowledged and media_peer and now >= next_frame:
                payload = pending.popleft() if pending else b"\xff" * 160
                media.sendto(struct.pack("!BBHII", 0x80, 0, seq & 0xFFFF, seq * 160, 17) + payload, media_peer)
                seq += 1
                next_frame = max(next_frame + 0.02, now - 0.04)
        raise AssertionError(f"SIP smoke deadline reached at stage {stage}, decoded packets {counts}")


if __name__ == "__main__":
    run()
