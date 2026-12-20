// Decodes the packets from EncoderTest with the same WebAssembly decoder the web app uses
// and checks that a 440 Hz tone comes out.
import fs from 'fs';
import { OpusDecoder } from 'opus-decoder';

const buf = fs.readFileSync(process.argv[2]);
const decoder = new OpusDecoder();
await decoder.ready;

let pos = 0, packets = 0, samples = 0, sumSq = 0, crossings = 0, prev = 0;
while (pos < buf.length) {
  const len = buf.readUInt16BE(pos);
  pos += 2;
  const out = decoder.decodeFrame(new Uint8Array(buf.subarray(pos, pos + len)));
  pos += len;
  packets++;
  const ch = out.channelData[0];
  for (let i = 0; i < out.samplesDecoded; i++) {
    const v = ch[i];
    sumSq += v * v;
    if (prev < 0 && v >= 0) crossings++;
    prev = v;
  }
  samples += out.samplesDecoded;
}

const rms = Math.sqrt(sumSq / Math.max(samples, 1));
const freq = crossings / (samples / 48000);
console.log(JSON.stringify({ packets, samples, rms: +rms.toFixed(3), freqHz: +freq.toFixed(1) }));
if (!(packets > 60 && rms > 0.2 && Math.abs(freq - 440) < 15)) {
  console.error('DECODE CHECK FAILED');
  process.exit(1);
}
console.log('DECODE CHECK OK');
