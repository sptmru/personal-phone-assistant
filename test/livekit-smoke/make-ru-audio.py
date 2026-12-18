"""Generate a reusable local Russian PCMU test input set via Azure Speech."""

import json
import os
import sys
from pathlib import Path
from urllib.request import Request, urlopen
from xml.sax.saxutils import escape


def main(env_file, output):
    settings = {}
    for line in Path(env_file).read_text().splitlines():
        key, _, value = line.partition("=")
        if key in {"AZURE_SPEECH_KEY", "AZURE_SPEECH_REGION"}:
            settings[key] = value.strip().strip("'\"")
    key = os.environ.get("AZURE_SPEECH_KEY") or settings.get("AZURE_SPEECH_KEY")
    region = os.environ.get("AZURE_SPEECH_REGION") or settings.get("AZURE_SPEECH_REGION")
    if not key or not region or not region.isascii() or not region.isalnum():
        raise SystemExit("Set AZURE_SPEECH_KEY and AZURE_SPEECH_REGION")
    output = Path(output)
    output.mkdir(exist_ok=True)
    corpus = json.loads(Path(__file__).with_name("ru-corpus.json").read_text())
    for case in corpus:
        for index, phrase in enumerate(case["say"]):
            body = ('<speak version="1.0" xml:lang="ru-RU" xmlns="http://www.w3.org/2001/10/synthesis">'
                    f'<voice name="ru-RU-DmitryNeural">{escape(phrase)}</voice></speak>')
            request = Request(f"https://{region}.tts.speech.microsoft.com/cognitiveservices/v1",
                              data=body.encode(), headers={
                                  "Ocp-Apim-Subscription-Key": key, "Content-Type": "application/ssml+xml",
                                  "X-Microsoft-OutputFormat": "raw-8khz-8bit-mono-mulaw",
                                  "User-Agent": "ppa-local-sip-benchmark",
                              })
            with urlopen(request, timeout=15) as response:
                audio = response.read()
            if not audio:
                raise RuntimeError(f"No fixture audio for {case['id']}")
            (output / f"{case['id']}-{index}.pcmu").write_bytes(audio)


if __name__ == "__main__":
    main(*sys.argv[1:])
