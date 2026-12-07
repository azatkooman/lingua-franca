// Turns the speech into 100 ms chunks of 16-bit PCM for Gemini and DeepL. Runs in an
// AudioContext made at 16 kHz (src/lib/RealtimeTranslationService.ts), so the browser does the
// resampling and 1600 samples are 100 ms.
class PcmChunker extends AudioWorkletProcessor {
    constructor() {
        super();
        this.buffer = new Int16Array(1600);
        this.filled = 0;
    }

    process(inputs) {
        const samples = inputs[0] && inputs[0][0];
        if (samples) {
            for (let index = 0; index < samples.length; index += 1) {
                const sample = Math.max(-1, Math.min(1, samples[index]));
                this.buffer[this.filled++] = sample < 0 ? sample * 0x8000 : sample * 0x7fff;
                if (this.filled === this.buffer.length) {
                    this.port.postMessage(this.buffer.buffer, [this.buffer.buffer]);
                    this.buffer = new Int16Array(1600);
                    this.filled = 0;
                }
            }
        }
        return true;
    }
}

registerProcessor('pcm-chunker', PcmChunker);
