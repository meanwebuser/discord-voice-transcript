"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.EOS = exports.BOS = void 0;
const crc32_1 = __importDefault(require("./crc32"));
exports.BOS = 2;
exports.EOS = 4;
class OggEncoder {
    constructor(stream) {
        this.stream = stream;
    }
    write(granulePos, streamNo, packetNo, chunk, flags = 0) {
        const lengthBytes = Math.ceil((chunk.length + 1) / 255) + 1;
        const headerBytes = 26 + lengthBytes;
        const header = Buffer.alloc(headerBytes + chunk.length);
        header.write('OggS');
        header.writeUInt8(flags, 5);
        header.writeUIntLE(granulePos, 6, 6);
        header.writeUInt32LE(streamNo, 14);
        header.writeUInt32LE(packetNo, 18);
        header.writeUInt8(lengthBytes - 1, 26);
        let i = 27;
        if (chunk.length) {
            let r = chunk.length;
            while (r >= 255) {
                header.writeUInt8(255, i++);
                r -= 255;
            }
            header.writeUInt8(r, i);
        }
        chunk.copy(header, headerBytes);
        chunk = header;
        chunk.writeInt32LE((0, crc32_1.default)(chunk), 22);
        try {
            this.stream.write(chunk);
            // PATCHED: Node WriteStream has a 16 KB highWaterMark; for a
            // voice recording at 2.5 ms/frame (~50 B/packet) the buffer
            // rarely fills, so the file on disk is stale and our
            // realtime transcriber sees no growth. Force a flush so
            // tail-readers always see the latest bytes.
            if (typeof this.stream.flush === 'function') this.stream.flush();
        }
        catch (e) { }
    }
    end() {
        this.stream.end();
    }
}
exports.default = OggEncoder;
//# sourceMappingURL=ogg.js.map